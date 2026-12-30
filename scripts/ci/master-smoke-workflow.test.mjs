import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { load } from 'js-yaml';
import { test } from 'node:test';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const workflow = (file) => load(readFileSync(join(root, '.github/workflows', file), 'utf8'));

// case: S-261.12
test('master smoke runs from nightly and on demand without replacing master CI', () => {
  const smoke = workflow('master-smoke.yml');
  const ci = workflow('ci.yml');

  assert.equal(smoke.on.push, undefined);
  assert.ok(Object.hasOwn(smoke.on, 'workflow_call'));
  assert.equal(smoke.on.workflow_call.inputs['checkout-ref'].required, true);
  assert.ok(Object.hasOwn(smoke.on, 'workflow_dispatch'));
  assert.equal(smoke.name, 'Master integration smoke');
  assert.equal(smoke.concurrency['cancel-in-progress'], false);
  assert.match(smoke.concurrency.group, /github\.run_id/);
  assert.equal(smoke.jobs.smoke.name, 'Integration smoke');
  assert.equal(smoke.jobs.smoke.if,
    "github.event_name != 'workflow_dispatch' || github.ref == 'refs/heads/master' || inputs.checkout-ref != ''");
  assert.equal(smoke.jobs.smoke.permissions.contents, 'read');
  assert.equal(smoke.jobs.smoke.steps.find((step) => step.uses?.startsWith('actions/checkout@')).with.ref,
    '${{ inputs.checkout-ref || github.sha }}');

  assert.equal(ci.name, 'CI');
  assert.deepEqual(ci.on.push.branches, ['master', 'rc/*', 'release/*']);
  assert.equal(ci.jobs.deps.if, undefined);
  assert.equal(ci.jobs['unit-shards'].if, undefined);
  assert.ok(ci.jobs['source-verification']);
  assert.ok(!Object.values(ci.jobs).some((job) => (job.steps ?? []).some((step) => /e2e\/journey\//.test(step.run ?? ''))));
});

// case: S-261.12
test('master smoke pins checkout provenance and runs Go kb-journey smoke checks', () => {
  const smoke = workflow('master-smoke.yml').jobs.smoke;
  const steps = smoke.steps;
  const sourceCheck = steps.find((step) => step.name === 'Verify exact source commit');
  const build = steps.find((step) => step.name === 'Build kb-journey');
  const local = steps.find((step) => step.name === 'Run kb-journey smoke validation, audit, and suite checks');
  const finalize = steps.find((step) => step.name === 'Record source and smoke results');

  assert.equal(sourceCheck.env.SOURCE_SHA, '${{ inputs.checkout-ref || github.sha }}');
  assert.match(sourceCheck.run, /\^\[0-9a-fA-F\]\{40\}\$/);
  assert.match(sourceCheck.run, /git rev-parse HEAD/);
  assert.ok(steps.indexOf(build) < steps.indexOf(local));
  assert.equal(local['continue-on-error'], true);
  assert.match(local.run, /kb-journey" validate --spec \.\/steps --json/);
  assert.match(local.run, /kb-journey" audit/);
  assert.match(local.run, /--studio-e2e-dir \.\.\/\.\.\/e2e\/studio/);
  assert.match(local.run, /go test -race \.\/suites\/installer \.\/suites\/plugins \.\/suites\/security \.\/suites\/workflows \.\/suites\/projects \.\/suites\/mcp \.\/suites\/activity \.\/suites\/cli-contracts \.\/suites\/auth/);
  assert.equal(finalize.if, 'always()');
  assert.equal(finalize.env.LOCAL_OUTCOME, '${{ steps.local.outcome }}');
  assert.match(finalize.run, /LOCAL_OUTCOME.*success/);
  assert.match(finalize.run, /SOURCE_SHA/);
  assert.ok(steps.some((step) => step.uses?.startsWith('actions/upload-artifact@') && step.if === 'always()'));
  assert.ok(!steps.some((step) => /e2e\/journey\//.test(step.run ?? '')));
});
