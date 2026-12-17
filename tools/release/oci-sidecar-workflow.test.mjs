import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const workflow = readFileSync(new URL('../../.github/workflows/release-build-candidate.yml', import.meta.url), 'utf8');

test('OCI work requires explicit opt-in for platform candidates', () => {
  assert.match(workflow, /experimental_oci_sidecar:\n(?:      [^\n]+\n)*?        default: false/);
  for (const name of ['Set up OCI builder for isolated candidate archives', 'Build isolated OCI sidecar from the candidate commit',
    'Upload isolated OCI candidate sidecar', 'Record OCI sidecar artifact identity']) {
    const step = workflow.split(`      - name: ${name}\n`)[1]?.split('\n      - name: ')[0];
    assert.ok(step, name);
    assert.match(step, /if: inputs\.experimental_oci_sidecar && inputs\.flow == 'platform'/);
  }
  assert.match(workflow, /inputs\.commit_sha/);
  assert.match(workflow, /inputs\.version/);
});

// case: S-377.1
test('experimental RC requires the OCI sidecar and forbids legacy canary delivery', () => {
  const step = workflow.split('      - name: Reject publication for experimental RC\n')[1]?.split('\n      - name: ')[0];
  assert.ok(step);
  assert.match(step, /\[\[ "\$CHANNEL" == stable && "\$DELIVER_CANARY" == false && "\$OCI" == true \]\]/);
});

// case: S-377.3
test('RC candidate identities cannot use legacy delivery routes', () => {
  const step = workflow.split('      - name: Reject RC identity outside experimental mode\n')[1]?.split('\n      - name: ')[0];
  assert.ok(step, 'RC identity guard must run before candidate checkout');
  assert.match(step, /CANDIDATE_ID: \$\{\{ inputs\.candidate_id \}\}/);
  assert.match(step, /EXPERIMENTAL_RC_TAG: \$\{\{ inputs\.experimental_rc_tag \}\}/);
  assert.match(step, /experimental RC mode required/);
});
