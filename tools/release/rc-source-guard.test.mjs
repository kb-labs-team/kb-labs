import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import yaml from 'js-yaml';

const { jobs } = yaml.load(readFileSync(new URL('../../.github/workflows/release-build-candidate.yml', import.meta.url), 'utf8'));
const steps = jobs['resolve-gate-policy'].steps;
const guard = steps.find(step => step.name === 'Verify protected RC source before checkout');

// case: S-377.1
test('RC source is checked before any checkout or execution of candidate code', () => {
  assert.ok(guard);
  assert.equal(guard.if, "inputs.experimental_rc_tag != ''");
  assert.ok(steps.indexOf(guard) < steps.findIndex(step => step.uses));
  for (const name of ['unit-test-gate', 'platform-e2e-gate', 'prepare-candidate']) {
    assert.deepEqual([].concat(jobs[name].needs), ['resolve-gate-policy']);
  }
  assert.equal(jobs['journey-gate'], undefined, 'redundant pre-build validate journey-gate is removed');
  assert.ok(jobs['candidate-acceptance'], 'candidate-acceptance barrier must gate signing');
  assert.match(jobs.build.if, /needs\.resolve-gate-policy\.result == 'success'/);
  assert.match(jobs.build.if, /needs\.candidate-acceptance\.result == 'success'/);
  assert.match(jobs['rc-aggregate-gate'].steps[0].run, /"\$POLICY" == success/);
});

// case: S-377.3
test('RC source guard accepts only the matching tag on protected master history', () => {
  assert.ok(guard);
  const commit = 'a'.repeat(40);
  const head = 'b'.repeat(40);
  const tag = 'platform-v1.2.3-rc.1';
  const mock = `
    gh() {
      case "$2" in
        repos/kb-labs-team/kb-labs/branches/master) echo "$MASTER_RESPONSE";;
        repos/kb-labs-team/kb-labs/compare/${commit}...${head}) echo "$COMPARE_RESPONSE";;
        repos/kb-labs-team/kb-labs/git/ref/tags/${tag}) echo "$REF_RESPONSE";;
        repos/kb-labs-team/kb-labs/git/tags/${'c'.repeat(40)}) echo "$ANNOTATED_RESPONSE";;
        *) return 99;;
      esac
    }
  `;
  function check(overrides = {}) {
    const result = spawnSync('bash', ['-c', mock + guard.run], { encoding: 'utf8', env: {
      PATH: process.env.PATH, GITHUB_REPOSITORY: 'kb-labs-team/kb-labs', GITHUB_REF: 'refs/heads/master',
      GITHUB_SHA: head, RC_TAG: tag, COMMIT: commit, CANDIDATE_ID: 'platform-1.2.3-rc.1', VERSION: '1.2.3',
      MASTER_RESPONSE: JSON.stringify({ protected: true, commit: { sha: head } }),
      COMPARE_RESPONSE: JSON.stringify({ status: 'ahead', base_commit: { sha: commit }, merge_base_commit: { sha: commit } }),
      REF_RESPONSE: JSON.stringify({ object: { type: 'commit', sha: commit } }),
      ANNOTATED_RESPONSE: JSON.stringify({ object: { type: 'commit', sha: commit } }),
      ...overrides,
    } });
    assert.ifError(result.error);
    assert.notEqual(result.status, null);
    return result.status;
  }
  assert.equal(check(), 0);
  assert.equal(check({ REF_RESPONSE: JSON.stringify({ object: { type: 'tag', sha: 'c'.repeat(40) } }) }), 0);
  for (const invalid of [
    { GITHUB_REF: 'refs/heads/develop' }, { GITHUB_SHA: commit }, { GITHUB_REPOSITORY: 'other/repo' },
    { COMMIT: 'master' }, { CANDIDATE_ID: 'platform-1.2.3-rc.2' }, { VERSION: '1.2.4' },
    { MASTER_RESPONSE: JSON.stringify({ protected: false, commit: { sha: head } }) },
    { COMPARE_RESPONSE: JSON.stringify({ status: 'diverged', base_commit: { sha: commit }, merge_base_commit: { sha: head } }) },
    { REF_RESPONSE: JSON.stringify({ object: { type: 'commit', sha: head } }) }, { REF_RESPONSE: '' },
  ]) assert.notEqual(check(invalid), 0, JSON.stringify(invalid));
});
